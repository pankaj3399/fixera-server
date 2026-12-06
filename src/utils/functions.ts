import jwt from 'jsonwebtoken'
import mongoose from 'mongoose';



/**
 * Session token. `pwv` binds the session to the credential state the login
 * checked (the user's passwordChangedAt when the login read the password
 * hash, 0 when the password was never reset): a reset committed after that
 * read, even in the same second or during the bcrypt comparison, revokes it.
 */
const generateToken = (id:mongoose.Types.ObjectId, passwordChangedAt?: Date | string | null)=>{

    const changedAt = passwordChangedAt ? new Date(passwordChangedAt).getTime() : 0;
    const payload = {
        id:id,
        pwv: Number.isFinite(changedAt) ? changedAt : 0,
    }


    const secret = process.env.JWT_SECRET;

    if(!secret){
        console.error("Please configure JWT_SECRET in environment variables");
        throw new Error("Configure environment variables");
    }

    const token = jwt.sign(payload,secret,{
        expiresIn:'30d'
    })

    return token;
}



export default generateToken;

