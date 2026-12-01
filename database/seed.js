require('dotenv').config();
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const User = require('./models/User');
const Task = require('./models/Task');

const seedDatabase = async () => {
  try {
    console.log("Connecting to MongoDB...");
    await mongoose.connect(process.env.MONGO_URI);
    console.log("✅ MongoDB Connected Successfully!");

    // Clear old data
    await User.deleteMany();
    await Task.deleteMany();
    console.log("Old data cleared.");

    // Create Users
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash('password123', salt);

    const admin = await User.create({
      name: 'Admin User',
      email: 'admin@test.com',
      password_hash: passwordHash,
      role: 'admin'
    });

    const normalUser = await User.create({
      name: 'John Doe',
      email: 'john@test.com',
      password_hash: passwordHash,
      role: 'user'
    });
    console.log("✅ Users created.");

    // Create Tasks for the normal user using 'user_id'
    await Task.create([
      {
        user_id: normalUser._id,
        title: 'Finish Database Schema',
        description: 'Create MongoDB models and seed data.',
        status: 'completed',
        priority: 'high',
        due_date: new Date(),
        estimated_time: 60 // 60 minutes
      },
      {
        user_id: normalUser._id,
        title: 'Review Backend API',
        description: 'Check if Member 3 is following the schema.',
        status: 'pending',
        priority: 'medium',
        due_date: new Date(new Date().setDate(new Date().getDate() + 3)),
        estimated_time: 30 // 30 minutes
      },
      {
        user_id: normalUser._id,
        title: 'Build Frontend Timer UI',
        description: 'Create the Start/Stop buttons.',
        status: 'in-progress',
        priority: 'high',
        due_date: new Date(new Date().setDate(new Date().getDate() + 1)),
        estimated_time: 120 // 2 hours
      }
    ]);
    console.log("✅ Tasks created.");
    
    console.log("--- SEEDING COMPLETE ---");
    console.log("Admin Login: admin@test.com / password123");
    console.log("User Login: john@test.com / password123");
    
    process.exit(0);
  } catch (error) {
    console.error("❌ Error seeding database:", error.message);
    process.exit(1);
  }
};

seedDatabase();